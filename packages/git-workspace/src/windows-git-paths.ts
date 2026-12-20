import { constants } from 'node:fs'
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Refusal } from './git-values.ts'

// CreateProcess and Git's startup-directory discovery run before Git reads core.longpaths.
const tooLong = (name: string) => name.length >= 260
const within = (dir: string, value: string) => {
  const relative = path.relative(dir, value)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}
type Run = (cwd: string, argv: string[], common?: string, ceiling?: string) => Promise<Buffer>

async function metadata(file: string) {
  try {
    return await stat(file)
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return
    throw error
  }
}
export async function windowsDiscoveryRoot(cwd: string) {
  if (process.platform === 'win32' && tooLong(cwd)) {
    for (let root = cwd; ; ) {
      if (await metadata(path.join(root, '.git'))) return root
      const up = path.dirname(root)
      if (up === root) break
      root = up
    }
  }
  return cwd
}

async function directoryPointer(file: string, prefix: string) {
  const info = await metadata(file)
  if (!info?.isFile() || info.size > 1024 * 1024) return
  const record = (await readFile(file, 'utf8')).replace(/[\r\n]+$/u, '')
  if (!record.startsWith(prefix) || record.length === prefix.length || /[\r\n\0]/u.test(record)) return
  return path.resolve(path.dirname(file), record.slice(prefix.length))
}

// Git for Windows resolves a junction back to the physical checkout before
// ls-files --others enters it. A cwd beyond MAX_PATH fails even with longpaths.
// Give only this read-only query a physical short root. Git still owns the real
// index, the exclude rules and the recursive walk through the child directories.
async function listingRoot(
  root: string,
  dir: string,
  args: string[],
  signal: AbortSignal | undefined,
  list: (cwd: string) => Promise<Buffer>,
) {
  const cwd = path.join(dir, 'files')
  const names: string[] = []
  const spec = args.at(-1) === '--' ? undefined : args.at(-1)?.split('/')[0]?.toLowerCase()
  await mkdir(cwd)
  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      signal?.throwIfAborted()
      const name = entry.name.toLowerCase()
      if (name === '.git' || (spec && name !== spec && name !== '.gitignore')) continue
      const source = path.join(root, entry.name)
      const target = path.join(cwd, entry.name)
      if (entry.isDirectory()) await symlink(source, target, 'junction')
      else if (entry.isFile() && name === '.gitignore')
        await copyFile(source, target, constants.COPYFILE_EXCL)
      else if (entry.isFile()) await writeFile(target, '', { flag: 'wx' })
      else continue
      names.push(target)
    }
    return await list(cwd)
  } finally {
    // Unlink individual entries. Never descend into a junction to clean up.
    for (const target of names) await unlink(target)
    await rmdir(cwd)
  }
}

/** Only trusted Git directory operands can be shortened. Index records and user pathspec bytes pass through unchanged. */
export async function withWindowsGitPaths(
  cwd: string,
  args: string[],
  run: Run,
  knownCommon?: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (process.platform !== 'win32') return run(cwd, args)
  const pinned = args[0]?.startsWith('--git-dir=') && args[1]?.startsWith('--work-tree=')
  const listing = args[0] === '--no-optional-locks' && args[1] === 'ls-files'
  const discovery = args[0] === 'rev-parse' || listing
  const needsRoot = listing && args.includes('--others') && tooLong(cwd)
  let gitDir = pinned
    ? args[0]!.slice('--git-dir='.length)
    : discovery
      ? await directoryPointer(path.join(cwd, '.git'), 'gitdir: ')
      : undefined
  if (needsRoot && !gitDir) {
    const dot = path.join(cwd, '.git')
    if ((await metadata(dot))?.isDirectory() && (await lstat(dot)).isDirectory()) gitDir = dot
  }
  const backing = pinned
    ? knownCommon
    : gitDir
      ? await directoryPointer(path.join(gitDir, 'commondir'), '')
      : undefined
  const common = backing && backing !== gitDir ? backing : undefined
  if (!tooLong(cwd) && !(gitDir && tooLong(gitDir)) && !(common && tooLong(common))) return run(cwd, args)
  const roots = [cwd, ...(gitDir ? [gitDir] : []), ...(common ? [common] : [])]
  let parent: string | undefined
  for (const candidate of [os.tmpdir(), os.homedir()]) {
    const resolved = await realpath(candidate)
    if (resolved.length + 32 < 260 && roots.every((root) => !within(root, resolved))) {
      parent = resolved
      break
    }
  }
  if (!parent)
    throw new Refusal(
      'GIT_SHORT_PATH_UNAVAILABLE',
      'Git needs a short local temporary directory outside this workspace.',
    )
  const dir = await mkdtemp(path.join(parent, 'ihg-'))
  const links: { physical: string; link: string }[] = []
  const short = async (value: string) => {
    if (!tooLong(value)) return value
    for (const entry of links) {
      if (!within(entry.physical, value)) continue
      const relative = path.join(entry.link, path.relative(entry.physical, value))
      if (!tooLong(relative)) return relative
    }
    const link = path.join(dir, String(links.length)),
      physical = await realpath(value)
    const original = await stat(physical, { bigint: true })
    try {
      await symlink(physical, link, 'junction')
    } catch (cause) {
      throw Object.assign(
        new Refusal(
          'GIT_SHORT_PATH_UNAVAILABLE',
          'A short local directory name could not be created for Git.',
        ),
        { cause },
      )
    }
    links.push({ physical, link })
    const actual = await stat(link, { bigint: true })
    if (
      !original.isDirectory() ||
      original.dev !== actual.dev ||
      original.ino !== actual.ino ||
      path.relative(physical, await realpath(link)) !== ''
    )
      throw new Refusal('PROPOSAL_REPOSITORY_CHANGED', 'The physical Git directory changed during startup.')
    return link
  }
  try {
    const deep = roots.filter(tooLong)
    if (deep.length > 1) {
      let shared = deep[0]!
      while (path.dirname(shared) !== shared && deep.some((item) => !within(shared, item)))
        shared = path.dirname(shared)
      if (
        tooLong(shared) &&
        deep.every(
          (item) => within(shared, item) && !tooLong(path.join(dir, '0', path.relative(shared, item))),
        )
      )
        await short(shared)
    }
    if (needsRoot && gitDir) {
      const metadataRoot = await short(gitDir)
      const shared = common && (await short(common))
      return await listingRoot(cwd, dir, args, signal, (launch) =>
        run(
          launch,
          ['--git-dir=' + path.relative(launch, metadataRoot), '--work-tree=.', ...args],
          shared ? path.relative(launch, shared) : undefined,
          dir,
        ),
      )
    }
    const launch = await short(cwd)
    const relativeToLaunch = async (target: string) => path.relative(launch, await short(target)) || '.'
    const argv = gitDir
      ? ['--git-dir=' + (await relativeToLaunch(gitDir)), '--work-tree=.', ...(pinned ? args.slice(2) : args)]
      : args
    const bytes = await run(launch, argv, common ? await relativeToLaunch(common) : undefined, dir)
    if (
      args[0] === 'rev-parse' &&
      ['--show-toplevel', '--absolute-git-dir', '--git-common-dir'].includes(args.at(-1)!)
    ) {
      const lines = bytes
        .toString('utf8')
        .replace(/\r?\n$/, '')
        .split(/\r?\n/)
      if (lines.some((p) => !p)) throw new Refusal('GIT_PATH_INVALID', 'Git returned an empty directory.')
      const resolved = await Promise.all(lines.map((p) => realpath(path.resolve(launch, p))))
      return Buffer.from(resolved.join('\n') + '\n')
    }
    return bytes
  } finally {
    // Remove only our junction entries, never recurse into a mapped working tree.
    for (const { link } of links.reverse()) {
      const info = await lstat(link)
      if (!info.isSymbolicLink())
        throw new Refusal('GIT_PATH_CLEANUP_FAILED', 'The temporary Git directory mapping changed.')
      await unlink(link)
    }
    await rmdir(dir)
  }
}
