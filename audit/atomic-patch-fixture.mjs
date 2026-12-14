import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'

export const patch = [
  '*** Begin Patch',
  '*** Update File: rate.mjs',
  '*** Move to: price.mjs',
  '@@',
  '-export const rate = 7',
  '+export const price = 9',
  '*** Update File: caller.mjs',
  '@@',
  "-import { rate } from './rate.mjs'",
  '-export const total = rate * 2',
  "+import { price } from './price.mjs'",
  '+export const total = price * 2',
  '*** Add File: test/price.test.mjs',
  "+import test from 'node:test'",
  "+import assert from 'node:assert/strict'",
  "+import { total } from '../caller.mjs'",
  "+test('updated total', () => assert.equal(total, 18))",
  '*** Delete File: obsolete.txt',
  '*** End Patch',
].join('\n')

export async function fixture(root) {
  const repo = path.join(root, 'repo')
  await mkdir(repo)
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.longpaths=true',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.autocrlf=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=test@localhost',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd: repo, encoding: 'utf8', windowsHide: true },
    ).trim()
  await Promise.all(
    Object.entries({
      'rate.mjs': 'export const rate = 7\n',
      'caller.mjs': "import { rate } from './rate.mjs'\nexport const total = rate * 2\n",
      'obsolete.txt': 'superseded\n',
      'local.txt': 'base\n',
    }).map(([name, data]) => writeFile(path.join(repo, name), data)),
  )
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'Public proposal fixture')
  const head = git('rev-parse', 'HEAD')
  await writeFile(path.join(repo, 'local.txt'), 'staged only\n')
  git('add', '--', 'local.txt')
  await writeFile(path.join(repo, 'local.txt'), 'working only\n')
  const localState = async () => ({
    head: git('rev-parse', 'HEAD'),
    index: (await readFile(path.join(repo, '.git/index'))).toString('base64'),
    work: await readFile(path.join(repo, 'local.txt'), 'utf8'),
    diff: git('diff', '--binary', '--no-ext-diff'),
    staged: git('diff', '--cached', '--binary', '--no-ext-diff'),
  })
  return { repo, git, head, localState }
}
