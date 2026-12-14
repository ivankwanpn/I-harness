import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  realpath,
  rename,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { toolContextJournalHeader } from '@ih-neo/commit-log-journal'
import { newProposalBinding } from '@ih-neo/git-workspace'
import { workspaceFileReader } from '@ih-neo/workspace-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import { projectSources } from '../src/project-sources.mjs'

const hash = (value) => createHash('sha256').update(value).digest('hex')
const pathKey = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
const unavailable = { code: 'PROJECT_SOURCE_UNAVAILABLE' }
const signal = new AbortController().signal

async function fixture() {
  const temp = await mkdtempDisposable(path.join(tmpdir(), 'neo-sources-'))
  onTestFinished(() => temp.remove())
  const base = await realpath(temp.path)
  const id = randomUUID()
  async function folder(relative) {
    const directory = path.join(base, relative)
    await mkdir(directory, { recursive: true })
    const info = await stat(directory, { bigint: true })
    const directoryId = hash(info.dev + ':' + info.ino)
    const key = pathKey(directory)
    const state = pathKey(path.join(base, 'sessions', hash(key)))
    return { id: hash(JSON.stringify([key, directoryId, state])), directoryId, path: directory, project: id }
  }
  const main = await folder('main')
  const left = await folder('left/stash')
  const right = await folder('right/stash')
  const catalog = { id, primaryFolderId: main.id, folders: [main, left, right] }
  const lookup = vi.fn(async () => catalog)
  const options = {
    owner: main.id,
    workspace: main.path,
    directoryId: main.directoryId,
    lookup,
    assertWorkspace: vi.fn(async () => {}),
  }
  const sources = projectSources(options)
  async function session(proposal = false) {
    const header = {
      ...toolContextJournalHeader('sample'),
      workspace: pathKey(main.path),
      directoryId: main.directoryId,
      ...(proposal && { proposal: await newProposalBinding(main.path) }),
    }
    const saved = await sources.capture({ proposal })
    if (saved) header.projectSources = saved
    return JSON.parse(JSON.stringify(header))
  }
  return { base, main, left, right, catalog, lookup, options, sources, folder, session }
}

it('leaves single-root, secondary and old sessions alone, even with a later catalog', async () => {
  const { sources, options, lookup, main, left, catalog, session } = await fixture()
  const standalone = projectSources({ ...options, lookup: undefined })
  expect(await standalone.capture({ proposal: true })).toBeUndefined()
  lookup.mockResolvedValueOnce(null)
  expect(await sources.capture({ proposal: false })).toBeUndefined()
  catalog.primaryFolderId = left.id
  expect(await sources.capture({ proposal: false })).toBeUndefined()
  catalog.primaryFolderId = main.id
  catalog.folders = [main]
  const old = await session()
  expect(old).not.toHaveProperty('projectSources')
  expect(options.assertWorkspace).not.toHaveBeenCalled()
  catalog.folders.push(left)
  lookup.mockClear()
  expect(await sources.list(old)).toEqual([])
  await expect(sources.resolve(old, left.id)).rejects.toMatchObject(unavailable)
  expect(lookup).not.toHaveBeenCalled()
})

it('admits only captured source IDs and never a path, label, injected row or unrelated session', async () => {
  const { sources, catalog, options, lookup, main, left, right, session } = await fixture()
  const header = await session()
  const saved = header.projectSources
  expect(saved).toEqual({
    version: 1,
    projectId: catalog.id,
    owner: main.id,
    roots: [left, right].map(({ id, directoryId }) => ({ id, directoryId, name: 'stash' })),
  })
  expect(lookup).toHaveBeenCalledWith(main.id)
  lookup.mockClear()
  for (const id of [main.id, left.directoryId, 'stash', left.path, '../stash', { id: left.id }, '__proto__'])
    await expect(sources.resolve(header, id)).rejects.toMatchObject(unavailable)
  for (const patch of [
    { directoryId: left.directoryId },
    { workspace: left.path },
    { projectSources: { ...saved, owner: left.id } },
    { projectSources: { ...saved, version: 2 } },
    { projectSources: { ...saved, path: right.path } },
  ])
    await expect(sources.resolve({ ...header, ...patch }, left.id)).rejects.toMatchObject(unavailable)
  const [root] = saved.roots
  for (const roots of [
    [root, root],
    [root, { ...root, id: right.id }],
    [{ ...root, path: right.path }],
    [{ ...root, name: 'stash\nother' }],
    [{ ...root, writable: true }],
  ]) {
    const forged = { ...header, projectSources: { ...saved, roots } }
    await expect(sources.resolve(forged, left.id)).rejects.toMatchObject(unavailable)
  }
  expect(lookup).not.toHaveBeenCalled()
  expect(await projectSources({ ...options, owner: hash('another store') }).list(header)).toEqual([])
  root.directoryId = hash('different')
  await expect(sources.resolve(header, left.id)).rejects.toMatchObject(unavailable)
  expect((await sources.resolve(header, right.id)).workspace).toBe(right.path)
})

it('rechecks membership per access, hiding revoked paths without dropping a surviving sibling', async () => {
  const { catalog, sources, options, main, left, right, lookup, session, folder } = await fixture()
  const header = await session()
  const added = await folder('added')
  catalog.folders = [main, added, right]
  await expect(sources.resolve(header, added.id)).rejects.toMatchObject(unavailable)
  await expect(sources.resolve(header, left.id)).rejects.toMatchObject(unavailable)
  const rows = await sources.list(header)
  expect(rows).toEqual([
    { id: left.id, directoryId: left.directoryId, name: 'stash', available: false, writable: false },
    {
      id: right.id,
      directoryId: right.directoryId,
      name: 'stash',
      workspace: right.path,
      available: true,
      writable: false,
    },
  ])
  expect(JSON.stringify(rows)).not.toContain(JSON.stringify(left.path))
  for (const change of [
    { project: randomUUID() },
    { project: null },
    { id: hash('another store') },
    { path: right.path },
    { directoryId: right.directoryId },
  ]) {
    catalog.folders = [main, { ...left, ...change }, right]
    await expect(sources.resolve(header, left.id)).rejects.toMatchObject(unavailable)
  }
  catalog.folders = [main, left, right]
  const other = randomUUID()
  lookup.mockResolvedValueOnce({
    ...catalog,
    id: other,
    folders: [main, left].map((f) => ({ ...f, project: other })),
  })
  await expect(sources.resolve(header, left.id)).rejects.toMatchObject(unavailable)
  lookup.mockRejectedValueOnce(Error(left.path))
  for (const row of await sources.list(header)) {
    expect(row.workspace).toBeUndefined()
    expect(row.available).toBe(false)
  }
  options.assertWorkspace.mockRejectedValueOnce(Error('closed'))
  await expect(sources.resolve(header, left.id)).rejects.toMatchObject(unavailable)
  main.project = null
  await expect(sources.resolve(header, left.id)).rejects.toMatchObject(unavailable)
})

it('changes the start of new sessions without changing the owner or grants of old ones', async () => {
  const { main, left, right, options, catalog, sources, session, folder } = await fixture()
  const header = await session()
  options.lookup
    .mockResolvedValueOnce(catalog)
    .mockResolvedValueOnce({ ...catalog, primaryFolderId: right.id })
  expect(await sources.capture({ proposal: false })).toBeUndefined()
  catalog.primaryFolderId = right.id
  catalog.folders = [right, main, left]
  expect(await sources.capture({ proposal: false })).toBeUndefined()
  const reopened = projectSources(options)
  expect((await reopened.resolve(header, left.id)).workspace).toBe(left.path)
  expect((await reopened.resolve(header, right.id)).workspace).toBe(right.path)
  expect(options.lookup).toHaveBeenLastCalledWith(main.id)
  const next = projectSources({
    ...options,
    owner: right.id,
    directoryId: right.directoryId,
    workspace: right.path,
  })
  const captured = await next.capture({ proposal: false })
  expect(captured.owner).toBe(right.id)
  expect(captured.roots.map((root) => root.id)).toEqual([main.id, left.id])
  await expect(next.resolve(header, left.id)).rejects.toMatchObject(unavailable)

  const added = await folder('new-start')
  options.lookup
    .mockResolvedValueOnce(catalog)
    .mockResolvedValueOnce({ ...catalog, folders: [right, left, added] })
  const duringChange = await next.capture({ proposal: false })
  expect(duringChange.roots.map((root) => root.id)).toEqual([left.id])
  catalog.folders.push(added)
  catalog.primaryFolderId = added.id
  await expect(reopened.resolve(header, added.id)).rejects.toMatchObject(unavailable)
  expect((await reopened.list(header)).map((row) => row.workspace)).toEqual([left.path, right.path])
  expect(header.workspace).toBe(pathKey(main.path))
  expect(header.projectSources.owner).toBe(main.id)
  catalog.primaryFolderId = null
  await expect(reopened.resolve(header, left.id)).rejects.toMatchObject(unavailable)
  catalog.primaryFolderId = added.id
  for (const folders of [
    [added, left],
    [added, main],
    [added, { ...main, project: randomUUID() }, left],
    [added, main, { ...left, project: null }],
    [added, main, { ...left, project: randomUUID() }],
    [main, left],
    [added, added, main, left],
    [{ ...added, project: randomUUID() }, main, left],
    [{ ...added, path: '../invalid' }, main, left],
  ]) {
    catalog.folders = folders
    await expect(reopened.resolve(header, left.id)).rejects.toMatchObject(unavailable)
  }
})

it('rejects replacement and directory links even when the linked target keeps its physical ID', async () => {
  const { base, left, right, sources, session } = await fixture()
  const header = await session()
  const parked = path.join(base, 'parked')
  await rename(left.path, parked)
  await mkdir(left.path)
  await expect(sources.resolve(header, left.id)).rejects.toMatchObject(unavailable)
  await rename(left.path, path.join(base, 'empty'))
  await symlink(parked, left.path, 'junction')
  await expect(sources.resolve(header, left.id)).rejects.toMatchObject(unavailable)
  expect((await sources.capture({ proposal: false })).roots.map((r) => r.id)).toEqual([right.id])
  const moved = path.join(base, 'moved')
  await rename(path.dirname(right.path), moved)
  await symlink(moved, path.dirname(right.path), 'junction')
  await expect(sources.resolve(header, right.id)).rejects.toMatchObject(unavailable)
  expect(await sources.capture({ proposal: false })).toBeUndefined()
})

it('requires the same physical owner even after the primary changes', async () => {
  const { base, main, left, right, catalog, sources, session } = await fixture()
  const header = await session()
  catalog.primaryFolderId = right.id
  expect((await sources.resolve(header, left.id)).workspace).toBe(left.path)
  await rename(main.path, path.join(base, 'prior'))
  await mkdir(main.path)
  await expect(sources.resolve(header, left.id)).rejects.toMatchObject(unavailable)
  catalog.primaryFolderId = main.id
  expect(await sources.capture({ proposal: false })).toBeUndefined()
})

// Every Git command runs inside a disposable synthetic folder with the same
// author, tree and timestamp, so even the initial commit IDs are identical.
async function repository(folder) {
  const cwd = folder.path
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        ...args,
      ],
      {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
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
  await writeFile(path.join(cwd, 'same.txt'), 'original\n')
  git('add', '--', 'same.txt')
  git('commit', '-qm', 'initial')
  await writeFile(path.join(cwd, 'same.txt'), 'local\n')
  return git
}

it('keeps Git folders read-only in ordinary sessions and refuses a borrowed proposal', async () => {
  const { main, left, right, sources, session } = await fixture()
  await repository(left)
  const header = await session()
  const source = await sources.resolve(header, left.id)
  expect(source.binding).toBeUndefined()
  expect(source.proposal).toBeUndefined()
  expect(typeof source.identity.ino).toBe('bigint')
  const read = await workspaceFileReader(source.workspace, source.identity)
  expect((await read({ path: 'same.txt' }, signal)).content).toBe('local\n')
  const binding = await newProposalBinding(left.path)
  header.projectSources.roots[0].proposal = binding
  for (const proposal of [undefined, true, binding, { ...binding, ref: 'refs/stash' }])
    await expect(sources.resolve({ ...header, proposal }, left.id)).rejects.toMatchObject(unavailable)
  const rows = await sources.list(header)
  expect(rows[0]).toMatchObject({ available: false, writable: false })
  expect(rows[0].workspace).toBeUndefined()
  expect(rows[1]).toMatchObject({ workspace: right.path, available: true, writable: false })
  expect(await sources.capture({ proposal: main.path })).toBeUndefined()
}, 20000)

it('isolates same-name repositories and leaves non-Git roots on the workspace reader', async () => {
  const { main, left, right, catalog, lookup, sources, options, session, folder } = await fixture()
  const primary = await repository(main)
  const first = await repository(left)
  const second = await repository(right)
  const notes = await folder('left/stash/docs')
  notes.name = '文件'
  await writeFile(path.join(notes.path, 'draft.txt'), 'draft')
  catalog.folders.push(notes)
  const header = await session(true)
  const [a, b, c] = header.projectSources.roots
  const bindings = [header.proposal, a.proposal, b.proposal]
  expect(new Set(bindings.map((x) => x.base)).size).toBe(1)
  expect(new Set(bindings.map((x) => x.repositoryId)).size).toBe(3)
  expect(new Set(bindings.map((x) => x.ref)).size).toBe(3)
  expect(c).toEqual({ id: notes.id, name: notes.name, directoryId: notes.directoryId })
  const readOnly = await sources.resolve(header, notes.id)
  expect(readOnly.proposal).toBeUndefined()
  expect(readOnly.binding).toBeUndefined()
  const read = await workspaceFileReader(readOnly.workspace, readOnly.identity)
  expect((await read({ path: 'draft.txt' }, signal)).content).toBe('draft')
  const rows = await sources.list(header)
  expect(rows.map((r) => [r.name, r.available, r.writable])).toEqual([
    ['stash', true, true],
    ['stash', true, true],
    ['文件', true, false],
  ])
  expect(Object.keys(rows[0]).sort()).toEqual([
    'available',
    'directoryId',
    'id',
    'name',
    'workspace',
    'writable',
  ])
  const { proposal, binding } = await sources.resolve(header, left.id)
  expect(binding).toEqual(a.proposal)
  const edit = proposal.tools(true).find((tool) => tool.definition.name === 'edit_file')
  const file = await proposal.readFilePage({ path: 'same.txt' }, signal)
  const change = await edit.execute(
    { path: file.path, revision: file.revision, version: file.version, oldText: 'original', newText: 'left' },
    { sessionId: 'sample', inputId: 'edit', callId: 'one', start: 1, request: 1, signal },
  )
  expect(change.errorCode, change.content).toBeUndefined()
  const reopened = projectSources(options)
  const updated = await reopened.resolve(header, left.id)
  const other = await reopened.resolve(header, right.id)
  expect((await updated.proposal.readFilePage({ path: file.path }, signal)).content).toBe('left\n')
  expect((await other.proposal.readFilePage({ path: file.path }, signal)).content).toBe('original\n')
  expect(first('show', binding.ref + ':same.txt')).toBe('left')
  for (const git of [primary, second]) expect(git('for-each-ref', 'refs/ih-neo')).toBe('')
  for (const git of [primary, first, second]) expect(git('rev-parse', 'HEAD')).toBe(binding.base)
  expect(await readFile(path.join(left.path, file.path), 'utf8')).toBe('local\n')
  const next = await sources.capture({ proposal: true })
  expect(next.roots[0].proposal.ref).not.toBe(binding.ref)
  lookup.mockResolvedValueOnce(catalog).mockResolvedValueOnce({ ...catalog, folders: [main, right] })
  await expect(sources.resolve(header, left.id)).rejects.toMatchObject(unavailable)
  // This new primary has no Git checkout. The original proposal is still the owner.
  catalog.primaryFolderId = notes.id
  expect((await reopened.resolve(header, left.id)).binding).toEqual(binding)
  a.proposal = b.proposal
  await expect(sources.resolve(header, left.id)).rejects.toMatchObject(unavailable)
  a.proposal = { ...binding, ref: 'refs/stash' }
  await expect(sources.resolve(header, left.id)).rejects.toMatchObject(unavailable)
  a.proposal = binding
  const anchor = binding.ref.replace('/proposals/', '/bases/')
  const tip = first('rev-parse', binding.ref)
  expect(first('rev-parse', anchor)).toBe(binding.base)
  expect(tip).not.toBe(binding.base)
  first('update-ref', anchor, tip)
  await expect(sources.resolve(header, left.id)).rejects.toMatchObject(unavailable)
  expect((await sources.resolve(header, right.id)).binding).toEqual(b.proposal)
  await rename(path.join(right.path, '.git'), path.join(right.path, 'prior'))
  await repository(right)
  expect(second('rev-parse', 'HEAD')).toBe(b.proposal.base)
  await expect(sources.resolve(header, right.id)).rejects.toMatchObject(unavailable)
}, 30000)
