import { execFileSync } from 'node:child_process'
import { mkdir, mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, onTestFinished, vi } from 'vitest'
import { prepareGitWorktree, readGitChanges } from '@ih-neo/git-workspace'

const signal = new AbortController().signal
async function folder(commit = true) {
  const root = await mkdtempDisposable(path.join(tmpdir(), 'ih-tree-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await root.remove()
  })
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) vi.stubEnv(name, undefined)
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  const source = path.join(root.path, '商品 目錄')
  const destination = path.join(root.path, '測試 空間', 'worktrees')
  const item = '數量 合計.txt'
  const file = path.join(source, item)
  await mkdir(source)
  const git = (cwd, ...args) => execFileSync('git', [
    '--no-optional-locks', '-c', 'core.quotePath=false', '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@localhost', ...args,
  ], { cwd, encoding: 'utf8', windowsHide: true }).trim()
  const run = (...args) => git(source, ...args)
  run('init', '-q', '-b', 'main')
  if (commit) {
    run('config', 'core.autocrlf', 'false')
    await writeFile(file, 'committed\n')
    run('add', '--', item)
    run('commit', '-qm', 'base')
  }
  const preview = () => prepareGitWorktree(source, destination, signal)
  return { source, destination, item, file, git, run, preview }
}

it('makes a detached checkout of the reviewed commit, keeps both original index and disk, and can start from a linked location', async () => {
  const { source, destination, file, item, git, run, preview } = await folder()
  await writeFile(file, 'staged\n')
  run('add', '--', item)
  await writeFile(file, 'manual\n')
  await writeFile(path.join(source, '草稿.txt'), 'private\n')
  const index = await readFile(path.join(source, '.git', 'index'))
  const refs = run('for-each-ref')
  const before = run('worktree', 'list', '--porcelain')
  const plan = await preview()
  expect(path.basename(plan.target)).toBe('商品 目錄 (worktree 1)')
  expect(plan).toMatchObject({
    branch: 'main', head: run('rev-parse', 'HEAD'),
    changes: { paths: 2, staged: 1, unstaged: 1, untracked: 1, conflicts: 0 },
  })
  await expect(readdir(destination)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(run('worktree', 'list', '--porcelain')).toBe(before)
  await expect(plan.create('not confirmed', signal)).rejects.toMatchObject({ code: 'WORKTREE_CHANGED' })
  const created = await plan.create(plan.digest, signal)
  expect(created).toMatchObject({ head: plan.head, path: plan.target, digest: plan.digest })
  expect(git(created.path, 'rev-parse', 'HEAD')).toBe(plan.head)
  expect(git(created.path, 'branch', '--show-current')).toBe('')
  expect(git(created.path, 'status', '--porcelain')).toBe('')
  expect(await readFile(path.join(created.path, item), 'utf8')).toBe('committed\n')
  expect(await readdir(created.path)).not.toContain('草稿.txt')
  await writeFile(path.join(created.path, item), 'new change\n')
  expect((await readGitChanges(created.path, async () => {}, { view: 'unstaged' }, signal)).text).toContain('+new change')
  await expect(plan.create(plan.digest, signal)).rejects.toMatchObject({ code: 'WORKTREE_CHANGED' })
  const second = await prepareGitWorktree(created.path, destination, signal)
  expect(second.branch).toBeNull()
  expect(path.basename(second.target)).toBe('商品 目錄 (worktree 2)')
  const nested = await second.create(second.digest, signal)
  expect(await readFile(path.join(nested.path, item), 'utf8')).toBe('committed\n')
  expect(await readFile(file, 'utf8')).toBe('manual\n')
  expect(run('symbolic-ref', 'HEAD')).toBe('refs/heads/main')
  expect(await readFile(path.join(source, '.git', 'index'))).toEqual(index)
  expect(run('for-each-ref')).toBe(refs)
}, 45000)

it('never overwrites an occupied destination, even after an exact confirmation', async () => {
  const { preview, run } = await folder()
  const before = run('worktree', 'list', '--porcelain')
  const plan = await preview()
  await mkdir(plan.target, { recursive: true })
  const mine = path.join(plan.target, 'my.txt')
  await writeFile(mine, 'mine')
  await expect(plan.create(plan.digest, signal)).rejects.toMatchObject({ code: 'EEXIST' })
  expect(await readFile(mine, 'utf8')).toBe('mine')
  expect(run('worktree', 'list', '--porcelain')).toBe(before)
}, 15000)

it('requires a fresh preview after a branch move, changes on disk or cancellation', async () => {
  const { preview, file, run, destination } = await folder()
  const first = await preview()
  await writeFile(file, 'new edit')
  await expect(first.create(first.digest, signal)).rejects.toMatchObject({ code: 'WORKTREE_CHANGED' })
  const next = await preview()
  run('commit', '--allow-empty', '-qm', 'moved')
  await expect(next.create(next.digest, signal)).rejects.toMatchObject({ code: 'WORKTREE_CHANGED' })
  const last = await preview()
  await expect(last.create(last.digest, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  await expect(readdir(destination)).rejects.toMatchObject({ code: 'ENOENT' })
}, 20000)

it('declines unborn repositories, overlapping roots and configured checkout helpers', async () => {
  const { run, source, preview } = await folder(false)
  await expect(preview()).rejects.toMatchObject({ code: 'GIT_COMMIT_REQUIRED' })
  await expect(prepareGitWorktree(source, path.join(source, 'trees'), signal))
    .rejects.toMatchObject({ code: 'WORKTREE_LOCATION' })
  run('config', 'filter.test.clean', 'unused')
  await expect(preview()).rejects.toMatchObject({ code: 'WORKTREE_UNSUPPORTED' })
}, 15000)
