import { expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, realpath, rename, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { newProposalBinding, openGitProposal, initialProposalFilePage, trackedAndUnignoredFiles } from '@ih-neo/git-workspace'
import { workspaceFileReader, searchContent, workingFileNames, indexFileNames, searchFileIndex } from '@ih-neo/workspace-tools'
import { runSourceSearch } from '../src/source-search.mjs'

async function project(format = 'sha1') {
  const root = await mkdtemp(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'neo-search-'),
  )
  const workspace = path.join(root, 'project'),
    outside = path.join(root, 'sibling')
  await Promise.all([mkdir(workspace), mkdir(outside)])
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.autocrlf=false',
        '-c',
        'user.name=Search',
        '-c',
        'user.email=fixture@localhost',
        ...args,
      ],
      { cwd: workspace, encoding: 'utf8', windowsHide: true },
    ).trim()
  git('init', '-q', '--object-format=' + format)
  const real = await realpath(workspace),
    { dev, ino } = await stat(real, { bigint: true })
  return {
    root,
    workspace,
    outside,
    git,
    source: { workspace: real, dev, ino },
    put: (name, bytes) => writeFile(path.join(workspace, name), bytes),
  }
}
const signal = () => new AbortController().signal

it('indexes physical nested repositories with their own ignores, and reports skipped gitfiles', async () => {
  const { workspace, put, git, source } = await project()
  const child = 'vendor/內層'
  await mkdir(path.join(workspace, child), { recursive: true })
  git('-C', child, 'init', '-q')
  await put('.gitignore', 'hidden/\n')
  await put(child + '/.gitignore', 'private.txt\n')
  await put(child + '/hit.txt', 'target')
  await put(child + '/private.txt', 'target')
  await mkdir(path.join(workspace, 'hidden'))
  git('-C', 'hidden', 'init', '-q')
  await put('hidden/file.txt', 'target')
  const result = await runSourceSearch(source, { pattern: 'target', glob: '**/*.txt' }, signal())
  expect(result.matches.map(hit => hit.path)).toEqual([child + '/hit.txt'])
  expect(result.nestedRepositories).toEqual([{ path: child + '/', indexed: true }])
  const catalog = await workingFileNames(source.workspace, trackedAndUnignoredFiles, signal(), source)
  const index = await indexFileNames(catalog, signal())
  const page = await searchFileIndex(index, { query: child + '/' }, signal())
  expect(page.items.map(entry => entry.path)).toEqual([child + '/.gitignore', child + '/hit.txt'])
  expect(page.nestedRepositories).toEqual(result.nestedRepositories)
  await mkdir(path.join(workspace, 'external'))
  await put('external/.git', 'gitdir: ../.git\n')
  await put('external/private.txt', 'target')
  const guarded = await workingFileNames(source.workspace, trackedAndUnignoredFiles, signal(), source)
  expect(guarded.files.has('external/private.txt')).toBe(false)
  expect(guarded.nestedRepositories).toContainEqual({ path: 'external/', indexed: false })
})

it('returns only admitted UTF-8 lines, attests byte and character positions and rejects a stale continuation', async () => {
  const { workspace, outside, source, put, git } = await project()
  await mkdir(path.join(workspace, 'src'))
  await writeFile(path.join(outside, 'foreign.ts'), 'mark-2\n')
  await symlink(outside, path.join(workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  await put('.gitignore', 'ignored.ts\n')
  const first = '\uFEFF🦊 = maRk-2'
  await put('src/a.ts', first + '\r\nmark-21 end\nmark-5')
  await put('src/b.ts', 'skip\nmark-6\n')
  await put('ignored.ts', 'mark-6')
  await put('src/bin.ts', Buffer.from('mark-6\n\0'))
  await put('src/invalid.ts', Buffer.from([109, 97, 114, 107, 45, 54, 10, 255]))
  git('add', 'src/a.ts', '.gitignore')
  const args = { pattern: 'mark-\\d+', regex: true, caseSensitive: false, glob: '**/*.ts', limit: 1 }
  const search = (args) => runSourceSearch(source, args, signal())
  const one = await search(args),
    firstHit = one.matches[0]
  expect(firstHit).toMatchObject({
    path: 'src/a.ts',
    line: 1,
    column: 6,
    offset: Buffer.byteLength('\uFEFF🦊 = '),
    matchBytes: 6,
  })
  const read = await workspaceFileReader(workspace)
  expect(
    (await read({ path: firstHit.path, offset: firstHit.offset, version: firstHit.version }, signal()))
      .content,
  ).toMatch(/^maRk-2/)
  const results = [...one.matches],
    skipped = { binary: 0, invalidUtf8: 0 }
  let cursor = one.nextCursor
  while (cursor) {
    const p = await search({ ...args, cursor })
    results.push(...p.matches)
    skipped.binary += p.skipped.binary
    skipped.invalidUtf8 += p.skipped.invalidUtf8
    cursor = p.nextCursor
  }
  expect(results.map((r) => [r.path, r.line])).toEqual([
    ['src/a.ts', 1],
    ['src/a.ts', 2],
    ['src/a.ts', 3],
    ['src/b.ts', 2],
  ])
  expect(results[1].lineOffset).toBe(Buffer.byteLength(first + '\r\n'))
  expect(skipped).toEqual({ binary: 1, invalidUtf8: 1 })
  await expect(search({ ...args, cursor: one.nextCursor, glob: 'src/**' })).rejects.toHaveProperty(
    'code',
    'STALE_SEARCH_CURSOR',
  )
  await put('src/a.ts', 'changed mark-6\n')
  await expect(search({ ...args, cursor: one.nextCursor })).rejects.toHaveProperty(
    'code',
    'STALE_SEARCH_CURSOR',
  )
  await expect(read({ path: firstHit.path, version: firstHit.version }, signal())).rejects.toHaveProperty(
    'code',
    'FILE_CHANGED',
  )
  await expect(search({ ...args, pattern: '(missing' })).rejects.toHaveProperty(
    'code',
    'INVALID_SEARCH_PATTERN',
  )
})

it.each(['sha1', 'sha256'])(
  'keeps a draft HEAD, committed proposal and dirty working tree distinct (%s)',
  async (format) => {
    const { workspace, git, source, put } = await project(format)
    await put('policy.ts', 'export const shipping = "base"\nshipping()\n')
    git('add', 'policy.ts')
    git('commit', '-qm', 'initial')
    const binding = await newProposalBinding(workspace),
      proposal = await openGitProposal(workspace, binding)
    const read = (args) => proposal.readFilePage(args, signal())
    const index = await readFile(path.join(workspace, '.git', 'index'))
    await put('policy.ts', 'export const shipping = "dirty"\n')
    const search = (s, args) => runSourceSearch({ ...source, ...s }, args, signal())
    const base = await search({ initial: true }, { pattern: 'shipping', limit: 1 })
    expect(base.revision).toBe(binding.base)
    expect(
      (
        await initialProposalFilePage(
          workspace,
          { path: 'policy.ts', version: base.matches[0].version },
          signal(),
        )
      ).content,
    ).toContain('"base"')
    const old = await search({ binding }, { pattern: 'shipping', limit: 1 })
    const edit = proposal.tools(true).find((t) => t.definition.name === 'edit_file')
    const result = await edit.execute(
      {
        path: 'policy.ts',
        revision: binding.base,
        version: old.matches[0].version,
        oldText: '"base"',
        newText: '"proposed"',
      },
      { sessionId: 's', inputId: 'i', start: 2, request: 3, callId: randomUUID(), signal: signal() },
    )
    expect(result.errorCode).toBeUndefined()
    const proposed = await search({ binding }, { pattern: 'shipping' }),
      dirty = await search({}, { pattern: 'shipping' })
    expect(proposed.matches[0].preview).toContain('"proposed"')
    expect(dirty.matches[0].preview).toContain('"dirty"')
    expect(proposed.revision).not.toBe(binding.base)
    expect(proposed.matches[0].version.length).toBe(format === 'sha1' ? 40 : 64)
    const hit = proposed.matches[0]
    const observed = { path: hit.path, revision: proposed.revision, version: hit.version }
    expect(await read({ ...observed, offset: hit.offset })).toHaveProperty(
      'content',
      'shipping = "proposed"\nshipping()\n',
    )
    expect(await read({ ...observed, offset: hit.lineOffset })).toHaveProperty(
      'content',
      'export const shipping = "proposed"\nshipping()\n',
    )
    await expect(
      search({ binding }, { pattern: 'shipping', limit: 1, cursor: old.nextCursor }),
    ).rejects.toHaveProperty('code', 'STALE_SEARCH_CURSOR')
    expect(await readFile(path.join(workspace, '.git', 'index'))).toEqual(index)
  },
)

it('searches literal text across buffers on a multi-megabyte line, rereads that Git blob and drains a cancelled scan', async () => {
  const { workspace, git, source, put } = await project()
  const bytes = 2 * 1024 * 1024 + 128 * 1024 - 2
  await put('bundle.js', 'a'.repeat(bytes) + 'RaTe\n🦊 other\n')
  git('add', 'bundle.js')
  git('commit', '-qm', 'large')
  const binding = await newProposalBinding(workspace),
    proposal = await openGitProposal(workspace, binding)
  for (const s of [source, { ...source, binding }]) {
    const page = await runSourceSearch(s, { pattern: 'rate', caseSensitive: false }, signal())
    expect(page.matches[0]).toMatchObject({ line: 1, column: bytes + 1, offset: bytes, matchBytes: 4 })
    expect(page.skipped.longLines).toBe(0)
  }
  const page = await runSourceSearch({ ...source, binding }, { pattern: 'RaTe' }, signal())
  const hit = page.matches[0]
  expect(
    (
      await proposal.readFilePage(
        { path: hit.path, version: hit.version, revision: page.revision, offset: hit.offset },
        signal(),
      )
    ).content,
  ).toBe('RaTe\n🦊 other\n')
  const regular = await runSourceSearch(source, { pattern: 'other$', regex: true }, signal())
  expect(regular.matches[0].line).toBe(2)
  expect(regular.skipped.longLines).toBe(1)
  const stop = new AbortController()
  let bytesObserved = 0
  const interrupted = runSourceSearch({ ...source, binding }, { pattern: 'never' }, stop.signal, (p) => {
    bytesObserved = p.bytesScanned
    stop.abort()
  })
  await expect(interrupted).rejects.toMatchObject({ name: 'AbortError' })
  expect(bytesObserved).toBeGreaterThan(0)
  await rename(path.join(workspace, 'bundle.js'), path.join(workspace, 'moved.js'))
})

it('continues beyond a sparse page of 2048 files even when that page contains no match', async () => {
  const names = Array.from({ length: 2050 }, (_, i) => String(i).padStart(5, '0') + '.ts')
  const source = {
    source: 'workspace',
    origin: 'sparse',
    files: new Set(names),
    skippedNames: 0,
    async visit(paths, sink) {
      for (const p of paths) {
        if (sink.done()) break
        const b = Buffer.from(p === names.at(-1) ? 'target' : 'other')
        sink.begin(p, 'a'.repeat(64), b.length)
        sink.data(b)
        sink.end()
      }
    },
  }
  const one = await searchContent(async () => source, { pattern: 'target' }, signal())
  expect(one.matches).toHaveLength(0)
  expect(one.nextCursor).toBeTruthy()
  const two = await searchContent(async () => source, { pattern: 'target', cursor: one.nextCursor }, signal())
  expect(two.matches[0].path).toBe(names.at(-1))
  expect(two.nextCursor).toBeNull()
})
import { tmpdir } from 'node:os'
