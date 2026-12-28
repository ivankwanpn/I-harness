import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { initialProposalFileBytes, newProposalBinding, openGitProposal } from '@ih-neo/git-workspace'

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

it.each(['sha1', 'sha256'])('previews only the selected regular blob and its verified proposal history (%s)', async format => {
  const f = await repository(format)
  const name = '報告 1.pdf', signal = blobsSignal
  const original = Buffer.from('%PDF-1.4\nfirst\0binary\n%%EOF', 'latin1')
  const latest = Buffer.from('%PDF-2.0\nnext\0bytes\n%%EOF', 'latin1')
  const before = f.blob(original), after = f.blob(latest)
  f.index([[name, before], ['wrong.png', before], ['alias.pdf', f.blob(name), '120000']])
  const { base, binding, proposal } = await f.open()
  const initial = await initialProposalFileBytes(f.root, { path: name }, signal)
  expect(initial).toEqual({ path: name, version: before, revision: base, totalBytes: original.length,
    content: new Uint8Array(original) })
  f.index([[name, after]])
  const tip = f.commit('Proposal', base)
  const unrelated = f.commit('Outside the proposal')
  f.git('update-ref', binding.ref.replace('/proposals/', '/bases/'), base)
  f.git('update-ref', binding.ref, tip)
  await writeFile(path.join(f.root, name), 'different checkout')
  const read = extra => proposal.readFileBytes({ path: name, ...extra }, signal)
  expect(await read()).toEqual({ path: name, version: after, revision: tip, totalBytes: latest.length,
    content: new Uint8Array(latest) })
  expect(await read({ revision: base, version: before })).toEqual(initial)
  for (const args of [{ revision: base }, { version: before }, { revision: base, version: after }])
    await expect(read(args)).rejects.toMatchObject({ code: 'STALE_PROPOSAL' })
  await expect(read({ revision: unrelated, version: after })).rejects.toMatchObject({ code: 'SOURCE_REVISION_UNAVAILABLE' })
  await expect(read({ path: 'alias.pdf' })).rejects.toMatchObject({ code: 'NOT_A_FILE' })
  await expect(read({ path: 'wrong.png' })).rejects.toMatchObject({ code: 'INVALID_PREVIEW_FORMAT' })
  await expect(read({ path: '../other.pdf' })).rejects.toMatchObject({ code: 'INVALID_GIT_ARGUMENTS' })
  await expect(read({ offset: 0 })).rejects.toMatchObject({ code: 'INVALID_GIT_ARGUMENTS' })
  await expect(proposal.readFilePage({ path: name }, signal)).rejects.toMatchObject({ code: 'NOT_A_TEXT_FILE' })
  expect(f.git('rev-parse', binding.ref)).toBe(tip)
  expect(await readFile(path.join(f.root, name), 'utf8')).toBe('different checkout')
}, 30000)

it('streams a bounded PDF and rejects an oversized image before requesting its blob', async () => {
  const f = await repository()
  const bytes = Buffer.alloc(5 * 1024 * 1024)
  bytes.write('%PDF-1.7\n')
  bytes.write('%%EOF', bytes.length - 5)
  const large = f.blob(Buffer.alloc(10 * 1024 * 1024 + 1))
  f.index([['report.pdf', f.blob(bytes)], ['large.png', large]])
  const { proposal } = await f.open()
  const page = await proposal.readFileBytes({ path: 'report.pdf' }, blobsSignal)
  expect(Buffer.from(page.content).equals(bytes)).toBe(true)
  const before = commands().length
  await expect(proposal.readFileBytes({ path: 'large.png' }, blobsSignal)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' })
  expect(commands().slice(before).some(args => args.includes('--batch'))).toBe(false)
  const stop = AbortSignal.abort()
  await expect(proposal.readFileBytes({ path: 'report.pdf' }, stop)).rejects.toBe(stop.reason)
}, 30000)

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
