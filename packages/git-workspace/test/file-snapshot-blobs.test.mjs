import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { newProposalBinding, openGitProposal } from '@ih-neo/git-workspace'

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal()
  return { ...real, spawn: vi.fn(real.spawn) }
})

async function repository(format = 'sha1') {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-file-blob-ids-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const run = (args, input) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.longpaths=true',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@localhost',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd: root, input, encoding: 'utf8', windowsHide: true },
    ).trim()
  const git = (...args) => run(args)
  git('init', '-q', '--object-format=' + format)
  const blob = (content) => run(['hash-object', '-w', '--stdin'], content)
  function index(entries) {
    run(
      ['update-index', '-z', '--index-info'],
      entries.map(([file, id, mode = '100644']) => `${mode} ${id}\t${file}\0`).join(''),
    )
  }
  const commit = (label, parent) =>
    git('commit-tree', git('write-tree'), ...(parent ? ['-p', parent] : []), '-m', label)
  async function open() {
    const base = commit('Base')
    git('update-ref', 'HEAD', base)
    const binding = await newProposalBinding(root)
    const proposal = await openGitProposal(root, binding)
    return { base, binding, proposal }
  }
  return { root, git, blob, index, commit, open }
}

const commands = () => vi.mocked(spawn).mock.calls.map(([, args]) => args)
const blobsSignal = new AbortController().signal

it('looks up regular object IDs from pinned revisions even as the proposal and checkout change', async () => {
  const f = await repository()
  const shared = f.blob('unchanged content'),
    old = f.blob('old content'),
    changed = f.blob('new content')
  f.index([
    ['same name.txt', shared, '100755'],
    ['src/changes.txt', old],
    ['removed.txt', shared],
    ['symbolic', f.blob('same name.txt'), '120000'],
  ])
  const { base, binding, proposal } = await f.open()
  const original = await proposal.fileSnapshot(blobsSignal)
  f.index([
    ['src/changes.txt', changed],
    ['removed.txt', '0'.repeat(base.length), '0'],
    ['gitlink', base, '160000'],
  ])
  const tip = f.commit('Proposal change', base)
  f.git('update-ref', binding.ref.replace('/proposals/', '/bases/'), base)
  f.git('update-ref', binding.ref, tip)
  await writeFile(path.join(f.root, 'same name.txt'), 'unstaged checkout bytes')
  const current = await proposal.fileSnapshot(blobsSignal)
  const recorded = await proposal.fileSnapshot(blobsSignal, base)
  const readIndex = () => readFile(path.join(f.root, '.git', 'index'))
  const before = await readIndex()
  const names = [
    'same name.txt',
    'src/changes.txt',
    'removed.txt',
    'symbolic',
    'gitlink',
    'src',
    'missing.txt',
  ]
  vi.mocked(spawn).mockClear()

  expect(original.revision).toBe(base)
  expect(current.revision).toBe(tip)
  const oldBlobs = await original.blobs(names, blobsSignal)
  expect(oldBlobs).toEqual(
    new Map([
      ['same name.txt', shared],
      ['src/changes.txt', old],
      ['removed.txt', shared],
    ]),
  )
  expect(await recorded.blobs(names, blobsSignal)).toEqual(oldBlobs)
  expect(await current.blobs(names, blobsSignal)).toEqual(
    new Map([
      ['same name.txt', shared],
      ['src/changes.txt', changed],
    ]),
  )
  expect(await current.existing(['symbolic', 'gitlink', 'src', 'missing.txt'], blobsSignal)).toEqual(
    new Set(['symbolic', 'gitlink', 'src']),
  )
  expect(commands()).toHaveLength(4)
  expect(commands().every((args) => args.includes('ls-tree'))).toBe(true)
  expect(await readIndex()).toEqual(before)
  expect(await readFile(path.join(f.root, 'same name.txt'), 'utf8')).toBe('unstaged checkout bytes')
  expect(f.git('rev-parse', 'HEAD')).toBe(base)
  expect(f.git('rev-parse', binding.ref)).toBe(tip)

  vi.mocked(spawn).mockClear()
  await expect(current.blobs(['same name.txt', '../outside'], blobsSignal)).rejects.toMatchObject({
    code: 'INVALID_GIT_ARGUMENTS',
  })
  const cancelled = new Error('cancel blob lookup')
  await expect(current.blobs(['same name.txt'], AbortSignal.abort(cancelled))).rejects.toBe(cancelled)
  expect(commands()).toEqual([])
})

it('batches long literal names, deduplicates requests and retains full SHA-256 IDs', async () => {
  const f = await repository('sha256')
  const shared = f.blob('one object for many files')
  const names = Array.from(
    { length: 71 },
    (_, i) => `dir with space ${'a'.repeat(180)}/${'b'.repeat(196)}/${'c'.repeat(112)}/name [${i}].txt`,
  )
  f.index(names.map((name) => [name, shared]))
  const { proposal } = await f.open()
  const snapshot = await proposal.fileSnapshot(blobsSignal)
  vi.mocked(spawn).mockClear()
  const result = await snapshot.blobs([...names, names[0], names[0] + '.missing'], blobsSignal)
  expect(shared).toHaveLength(64)
  expect(result).toEqual(new Map(names.map((name) => [name, shared])))
  const launches = commands()
  expect(launches.length).toBeGreaterThan(1)
  expect(launches.length).toBeLessThan(8)
  expect(launches.flatMap((args) => args.slice(args.indexOf('--') + 1))).toEqual([
    ...names,
    names[0] + '.missing',
  ])
  for (const args of launches)
    expect(args.slice(args.indexOf('--') + 1).reduce((n, p) => n + p.length + 3, 0)).toBeLessThanOrEqual(
      12000,
    )
})

it('uses one streaming metadata scan when even a single path is too large for the argument budget', async () => {
  const f = await repository()
  const folder = Array(65)
    .fill('segment-' + 'z'.repeat(192))
    .join('/')
  const file = folder + '/selected.txt'
  const id = f.blob('recorded only in the tree')
  f.index([[file, id]])
  const { proposal } = await f.open()
  const snapshot = await proposal.fileSnapshot(blobsSignal)
  vi.mocked(spawn).mockClear()
  expect(await snapshot.blobs([file, folder + '/missing.txt', file, folder], blobsSignal)).toEqual(
    new Map([[file, id]]),
  )
  expect(await snapshot.existing([file, folder], blobsSignal)).toEqual(new Set([file, folder]))
  expect(commands()).toHaveLength(2)
  for (const argv of commands()) {
    expect(argv).toContain('ls-tree')
    expect(argv).not.toContain(file)
    expect(argv).not.toContain(folder)
  }
})
