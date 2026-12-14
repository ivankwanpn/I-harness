import { expect, it } from 'vitest'
import { mkdtemp, mkdir, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { indexFileNames, searchFileIndex, workingFileNames } from '../src/file-search.ts'

it('discovers Unicode, hidden and nested paths in a non-Git directory without traversing metadata, dependency or linked directories', async () => {
  const root = await mkdtemp(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'neo-working-files-'),
  )
  const workspace = path.join(root, 'source'),
    other = path.join(root, 'sibling')
  for (const dir of [
    workspace,
    other,
    ...['例 子', '.git', 'node_modules'].map((d) => path.join(workspace, d)),
  ])
    await mkdir(dir)
  await Promise.all(
    [
      [workspace, '例 子/文字.txt'],
      [workspace, '.visible'],
      [workspace, '.git/metadata'],
      [workspace, 'node_modules/dependency'],
      [other, 'other-only.txt'],
    ].map(([dir, file]) => writeFile(path.join(dir, file), 'sample')),
  )
  await symlink(other, path.join(workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  const signal = new AbortController().signal
  let scans = 0
  await expect(
    workingFileNames(
      workspace,
      async () => {
        scans++
        return undefined
      },
      signal,
      await stat(other, { bigint: true }),
    ),
  ).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
  expect(scans).toBe(0)
  const catalog = await workingFileNames(workspace, async () => undefined, signal)
  expect([...catalog.files].sort()).toEqual(['.visible', '例 子/文字.txt'])
  const index = await indexFileNames(catalog, signal)
  expect((await searchFileIndex(index, { query: '例 子/' }, signal)).items).toEqual([
    { kind: 'file', path: '例 子/文字.txt' },
  ])
})
it('binds a cursor to its query, names and source and allows large lookups to be cancelled', async () => {
  const signal = new AbortController().signal
  const files = new Set(
    Array.from({ length: 18000 }, (_, i) => 'src/area' + (i % 20) + '/module' + i + '.ts'),
  )
  const source = { source: 'workspace', origin: 'one', files, skippedNames: 0 }
  const index = await indexFileNames(source, signal)
  const args = { query: 'module', limit: 13 }
  const page = await searchFileIndex(index, args, signal)
  const two = await searchFileIndex(index, { ...args, cursor: page.nextCursor }, signal)
  expect(new Set([...page.items, ...two.items].map((x) => x.path)).size).toBe(26)
  await expect(
    searchFileIndex(index, { ...args, query: 'src', cursor: page.nextCursor }, signal),
  ).rejects.toMatchObject({ code: 'STALE_FILE_CURSOR' })
  const other = await indexFileNames({ ...source, origin: 'two' }, signal)
  await expect(searchFileIndex(other, { ...args, cursor: page.nextCursor }, signal)).rejects.toMatchObject({
    code: 'STALE_FILE_CURSOR',
  })
  const stop = new AbortController()
  const pending = searchFileIndex(index, args, stop.signal)
  stop.abort()
  await expect(pending).rejects.toBe(stop.signal.reason)
})
import { tmpdir } from 'node:os'
