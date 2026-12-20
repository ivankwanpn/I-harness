import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readDirectoryStatus, readGitChanges } from '@ih-neo/git-workspace'

let base, root
const git = (...args) =>
  execFileSync('git', ['--no-optional-locks', '-c', 'core.quotePath=false', ...args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  })
const changes = (view, file) =>
  readGitChanges(root, async () => {}, { view, path: file }, new AbortController().signal)

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'neo-review-'))
  root = path.join(base, '開發 專案')
  await mkdir(root)
  vi.stubEnv('HOME', base)
  vi.stubEnv('USERPROFILE', base)
  vi.stubEnv('XDG_CONFIG_HOME', base)
  await writeFile(path.join(base, '.gitconfig'), '[core]\n\tautocrlf = true\n')
  git('init', '-q', '-b', 'main')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(base, { recursive: true, force: true })
})

it('shows readable paths and matches the user checkout without counting normalized CRLF as edits', async () => {
  const name = '報價 表.txt'
  await writeFile(path.join(root, name), '18\n')
  await writeFile(path.join(root, 'README.md'), 'alpha\nbeta\n')
  git('add', '--', name, 'README.md')
  await writeFile(path.join(root, name), '22\r\n')
  await writeFile(path.join(root, 'README.md'), 'alpha\nbeta\r\n')
  await writeFile(path.join(root, '新餐牌.txt'), 'coffee\n')
  const index = await readFile(path.join(root, '.git/index'))
  const status = (await changes('status')).text
  expect(status).toContain('?? 新餐牌.txt')
  expect(status).toContain('AM "' + name + '"')
  expect(status).toEqual(git('status', '--porcelain=v1', '--branch'))
  expect((await changes('unstaged')).text).toEqual(git('diff', '--no-color'))
  expect((await changes('staged', name)).text).toContain('b/' + name)
  expect((await changes('unstaged', 'README.md')).text).toBe('')
  expect(await readFile(path.join(root, '.git/index'))).toEqual(index)

  // A local opt-out must take precedence over the user default.
  git('config', 'core.autocrlf', 'false')
  const raw = (await changes('unstaged', 'README.md')).text
  expect(raw).toContain('+beta\r\n')
  expect(raw).toEqual(git('diff', '--no-color', '--', 'README.md'))
}, 20000)

it('returns precise targets for renames, split status and individual untracked files in a directory', async () => {
  const read = () => readDirectoryStatus(root, async () => {}, new AbortController().signal)
  git('config', 'core.autocrlf', 'false')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@localhost')
  await writeFile(path.join(root, '原 檔.txt'), 'one\ntwo\nthree\nfour\nfive\n')
  await writeFile(path.join(root, 'note.txt'), 'base\n')
  git('add', '--', '原 檔.txt', 'note.txt')
  git('commit', '-qm', 'base')
  git('mv', '--', '原 檔.txt', '新 檔.txt')
  await writeFile(path.join(root, 'note.txt'), 'stage\n')
  git('add', '--', 'note.txt')
  await writeFile(path.join(root, 'note.txt'), 'work\n')
  await mkdir(path.join(root, 'drafts'))
  await writeFile(path.join(root, 'drafts', '一 二.txt'), 'draft\n')
  const index = await readFile(path.join(root, '.git/index'))
  const result = await read()
  expect(result.entries).toEqual(expect.arrayContaining([
    { display: 'MM note.txt', path: 'note.txt' },
    { display: 'R  原 檔.txt -> 新 檔.txt', path: '新 檔.txt' },
    { display: '?? drafts/一 二.txt', path: 'drafts/一 二.txt' },
  ]))
  expect(result.text.split('\n').slice(1, -1)).toEqual(result.entries.map((item) => item.display))
  expect(await readFile(path.join(root, '.git/index'))).toEqual(index)
}, 20000)
