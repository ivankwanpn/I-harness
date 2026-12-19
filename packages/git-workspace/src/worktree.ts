import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rmdir } from 'node:fs/promises'
import path from 'node:path'
import { oid, Refusal } from './git-values.ts'
import type { ProposalCommand } from './index.ts'

type Repository = { id: string; common: string; gitDir: string; command: ProposalCommand }
type Dependencies = {
  open: (folder: string) => Promise<Repository>
  conversion: (repo: Repository, signal: AbortSignal) => Promise<string[]>
}

const stale = () => new Refusal('WORKTREE_CHANGED', 'Review the source and destination again.')
const unsupported = () =>
  new Refusal('WORKTREE_UNSUPPORTED', 'Choose a full checkout without custom checkout drivers.')
const unavailable = () =>
  new Refusal('WORKTREE_LOCATION', 'Choose a new worktree location outside the source directory.')
const hash = (input: string | Buffer) => createHash('sha256').update(input).digest('hex')
const same = (first: string, second: string) => path.relative(first, second) === ''
const within = (root: string, target: string) => {
  const relative = path.relative(root, target)
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
}

async function physical(directory: string) {
  const info = await lstat(directory, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink() || !same(await realpath(directory), directory))
    throw unavailable()
  return hash(info.dev + ':' + info.ino)
}

async function destination(root: string, workspace: string, repo: Repository) {
  if (!path.isAbsolute(root) || /[\0\r\n]/.test(root)) throw unavailable()
  let ancestor = path.resolve(root)
  while (true) {
    try {
      await lstat(ancestor)
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      const up = path.dirname(ancestor)
      if (up === ancestor) throw unavailable()
      ancestor = up
    }
  }
  const parent = await realpath(ancestor)
  const identity = await physical(parent)
  const planned = path.join(parent, path.relative(ancestor, root))
  const leaf = path.basename(workspace)
  const original = same(planned, path.dirname(workspace)) ? leaf.replace(/ \(worktree \d+\)$/, '') : leaf
  const label = Array.from(original.replace(/[\x00-\x1f<>:"/\\|?*\u202a-\u202e\u2066-\u2069]/g, '-'))
    .slice(0, 48).join('')
  // Pick a readable location in the managed root. Reservation still uses
  // exclusive mkdir, even if two previews saw the same next number.
  const existing = same(parent, planned) ? await readdir(parent) : []
  const names = new Set(existing.map((name) => name.normalize().toLowerCase()))
  const name = (number: number) => (label || 'project') + ' (worktree ' + number + ')'
  let number = 1
  while (names.has(name(number).normalize().toLowerCase())) number++
  const target = path.join(planned, name(number))
  if ([workspace, repo.common, repo.gitDir].some((source) => within(source, target))) throw unavailable()
  // A temporary short-path alias must never be written into Git's persistent
  // worktree registration. Very long roots need a shorter physical path.
  if (process.platform === 'win32' &&
      [workspace, repo.gitDir, repo.common, target].some((p) => p.length >= 260)) throw unavailable()
  return {
    target,
    async reserve() {
      if (await physical(parent) !== identity) throw stale()
      let directory = parent
      const relative = path.relative(parent, planned)
      for (const segment of relative ? relative.split(path.sep) : []) {
        directory = path.join(directory, segment)
        try {
          await mkdir(directory, { mode: 0o700 })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        await physical(directory)
      }
      if (await physical(parent) !== identity) throw stale()
      await mkdir(target, { mode: 0o700 })
      return physical(target)
    },
  }
}

// A local checkout may declare external processes. Refuse custom drivers before
// even asking for status. The shared runner already disables global configuration,
// hooks, fsmonitor, lazy fetching and optional index writes.
async function checkConfig(repo: Repository, signal: AbortSignal) {
  try {
    const names = await repo.command([
      'config', '--name-only', '--get-regexp',
      '^(filter\\..*\\.(clean|smudge|process)|core\\.worktree|extensions\\.partialclone)$',
    ], { signal, maximum: 128 * 1024 })
    if (names.length) throw unsupported()
  } catch (e) {
    if (!(e instanceof Error && 'exitCode' in e && e.exitCode === 1)) throw e
  }
}

const fixed = ['-c', 'submodule.recurse=false', '-c', 'core.sparseCheckout=false',
  '-c', 'index.sparse=false', '-c', 'worktree.useRelativePaths=false']

async function inspect(repo: Repository, deps: Dependencies, signal: AbortSignal) {
  await checkConfig(repo, signal)
  const conversion = await deps.conversion(repo, signal)
  const raw = await repo.command([
    ...conversion, '-c', 'submodule.recurse=false', 'status', '--porcelain=v2', '--branch',
    '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=all',
  ], { signal, maximum: 16 * 1024 * 1024 })
  let head = '', branch = ''
  const changes = { paths: 0, staged: 0, unstaged: 0, untracked: 0, conflicts: 0 }
  for (const record of raw.toString('utf8').split('\0')) {
    if (record.startsWith('# branch.oid ')) head = record.slice(13)
    else if (record.startsWith('# branch.head ')) branch = record.slice(14)
    else if (record.startsWith('1 ')) {
      changes.paths++
      if (record[2] !== '.') changes.staged++
      if (record[3] !== '.') changes.unstaged++
    } else if (record.startsWith('? ')) {
      changes.paths++
      changes.untracked++
    } else if (record.startsWith('u ')) {
      changes.paths++
      changes.conflicts++
    } else if (record && !record.startsWith('# ')) throw unsupported()
  }
  if (head === '(initial)') throw new Refusal('GIT_COMMIT_REQUIRED', 'Make an initial commit first.')
  if (!oid(head) || !branch) throw unsupported()
  return { head, branch: branch === '(detached)' ? null : branch, changes, conversion, version: hash(raw) }
}

export async function prepareTree(workspace: string, root: string, signal: AbortSignal, deps: Dependencies) {
  signal.throwIfAborted()
  const source = await realpath(workspace)
  const repo = await deps.open(source)
  const plan = await destination(root, source, repo)
  const { target } = plan
  const { head, branch, changes, conversion, version } = await inspect(repo, deps, signal)
  const digest = hash(JSON.stringify(['worktree/1', randomUUID(), repo.id, source, target, head, version, conversion]))
  let used = false
  const create = async (confirmation: string, active: AbortSignal) => {
    if (used || confirmation !== digest) throw stale()
    used = true
    active.throwIfAborted()
    const current = await deps.open(source)
    if (current.id !== repo.id) throw stale()
    const next = await inspect(current, deps, active)
    if (next.head !== head || next.version !== version || next.conversion.join() !== conversion.join()) throw stale()
    active.throwIfAborted()
    const directoryId = await plan.reserve()
    let issued = false
    try {
      active.throwIfAborted()
      if (await physical(target) !== directoryId) throw stale()
      // From here finish the Git operation even if its caller switches views.
      // No force, checkout reset, branch movement, cleanup of files or stashing.
      issued = true
      await repo.command([...fixed, 'worktree', 'add', '--quiet', '--detach', '--no-checkout', target, head])
      if (await physical(target) !== directoryId) throw stale()
      const linked = await deps.open(target)
      if (!same(linked.common, repo.common) || same(linked.gitDir, repo.gitDir) ||
          !within(path.join(repo.common, 'worktrees'), linked.gitDir)) throw stale()
      const complete = new AbortController().signal
      await checkConfig(linked, complete)
      const run = (...args: string[]) => linked.command([...fixed, ...conversion, ...args])
      const resolved = (await run('rev-parse', '--verify', 'HEAD^{commit}')).toString('utf8').trim()
      if (resolved !== head) throw stale()
      await run('read-tree', head)
      // checkout-index without --force refuses to clobber an intervening file.
      await run('checkout-index', '--all')
      const after = await inspect(linked, deps, complete)
      if (after.head !== head || after.branch !== null || after.changes.paths ||
          await physical(target) !== directoryId) throw stale()
      return { directoryId, path: target, head, digest }
    } catch (error) {
      if (!issued) {
        if (await physical(target) === directoryId) await rmdir(target).catch(() => {})
        throw error
      }
      // The directory might already contain user work. Never recursively clean it up.
      throw Object.assign(new Refusal('WORKTREE_UNCONFIRMED', 'Check the destination before trying again.'),
        { path: target, cause: error })
    }
  }
  return { source, target, head, branch, changes: Object.freeze(changes), digest, create }
}
