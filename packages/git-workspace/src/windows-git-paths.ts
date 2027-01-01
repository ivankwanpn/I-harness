import { execFile } from 'node:child_process'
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
import { promisify } from 'node:util'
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
  cwd: string,
  args: string[],
  signal: AbortSignal | undefined,
  list: () => Promise<Buffer>,
) {
  const names: string[] = []
  const spec = args.at(-1) === '--' ? undefined : args.at(-1)?.split('/')[0]?.toLowerCase()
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
    return await list()
  } finally {
    // Unlink individual entries. Never descend into a junction to clean up.
    for (const target of names) await unlink(target)
  }
}

// Only skip the launcher's Git options, never search through refs or pathspecs.
export function gitSubcommand(args: string[]) {
  let start = 0
  for (;;) {
    const arg = args[start]
    if (arg === '-c' || arg === '-C') start += 2
    else if (arg === '--no-optional-locks' || arg?.startsWith('--git-dir=') || arg?.startsWith('--work-tree='))
      start++
    else return args.slice(start)
  }
}

function metadataCommand(command: string[], privateIndex: boolean) {
  const args = gitSubcommand(command)
  switch (args[0]) {
    case 'rev-parse':
    case 'rev-list':
    case 'for-each-ref':
    case 'update-ref':
    case 'cat-file':
    case 'ls-tree':
    case 'diff-tree':
    case 'merge-base':
    case 'log':
    case 'commit-tree':
      return true
    case 'hash-object':
      return args.length === 4 && args[1] === '-w' && args[2] === '--stdin' && args[3] === '--no-filters'
    case 'read-tree':
      return privateIndex && args.length === 2 && !args[1]!.startsWith('-')
    case 'update-index':
      return privateIndex && args.length === 3 && args[1] === '-z' && args[2] === '--index-info'
    case 'write-tree':
      return privateIndex && args.length === 1
    default:
      return false
  }
}

const relative = (from: string, to: string) => path.relative(from, to).split(path.sep).join('/') || '.'

const changed = () =>
  new Refusal('PROPOSAL_REPOSITORY_CHANGED', 'The physical Git directory changed during startup.')

// Git checks the owner of its discovery directory. With a short entry point
// that's not the original checkout or its gitfile. Check those owners too,
// using short *parent* junctions so the final component is the real object.
const ownerCheck = [
  "$ErrorActionPreference='Stop'",
  '$me=[Security.Principal.WindowsIdentity]::GetCurrent()',
  '$principal=[Security.Principal.WindowsPrincipal]::new($me)',
  'foreach ($p in $env:IH_ROOT,$env:IH_DOT,$env:IH_ADMIN,$env:IH_COMMON) {',
  '  $attrs=[IO.File]::GetAttributes($p)',
  '  if ($attrs -band [IO.FileAttributes]::ReparsePoint) { exit 1 }',
  '  $part=[Security.AccessControl.AccessControlSections]::Owner',
  '  $acl=if ($attrs -band [IO.FileAttributes]::Directory) { [IO.Directory]::GetAccessControl($p,$part) } else { [IO.File]::GetAccessControl($p,$part) }',
  '  $sid=$acl.GetOwner([Security.Principal.SecurityIdentifier])',
  '  if ($sid.Equals($me.User)) { continue }',
  '  if (!$sid.IsWellKnown([Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid) -or !$principal.IsInRole($sid)) { exit 1 }',
  '}',
  "[Console]::Write('owned')",
].join('\n')

type Layout = { root: string; dot: string; admin: string; common: string }

async function verifyOwners(
  layout: Layout,
  short: (parent: string, leaf: string) => Promise<string>,
  signal?: AbortSignal,
) {
  const system = process.env.SystemRoot || 'C:/Windows'
  const denied = () => new Refusal('GIT_OWNERSHIP_UNVERIFIED', 'Cannot verify Git repository ownership.')
  const binary = path.join(system, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const program = await realpath(binary).catch(() => {
    throw denied()
  })
  const env: NodeJS.ProcessEnv = { SystemRoot: system, WINDIR: system }
  const checks: Array<() => Promise<void>> = []
  for (const [name, original] of Object.entries(layout)) {
    if (within(original, program)) throw denied()
    const leaf = path.basename(original)
    const mapped = path.join(await short(path.dirname(original), leaf), leaf)
    const before = await stat(original, { bigint: true })
    if (tooLong(mapped) || path.relative(original, await realpath(mapped))) throw changed()
    env['IH_' + name.toUpperCase()] = mapped
    checks.push(async () => {
      const after = await stat(mapped, { bigint: true })
      if (before.dev !== after.dev || before.ino !== after.ino || path.relative(original, await realpath(mapped)))
        throw changed()
    })
  }
  const result = await promisify(execFile)(
    program,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ownerCheck],
    { cwd: path.dirname(program), env, signal, windowsHide: true, encoding: 'utf8', maxBuffer: 8192, timeout: 10000 },
  ).catch(() => {
    signal?.throwIfAborted()
    throw denied()
  })
  if (result.stdout !== 'owned') throw denied()
  const recheck = () => Promise.all(checks.map((check) => check()))
  await recheck()
  return recheck
}

// Neither -C nor --work-tree can name the long checkout: both cause Git to
// chdir to its physical path. Discover through a real short directory with
// the actual admin directory mounted as .git. Never bind to that short cwd.
async function discover(run: Run, entry: string, layout: Layout, args: string[], common?: string) {
  // Keep the original absolute-path query. Only the reported worktree root
  // is the temporary entry; both Git directories must match the real ones.
  const result = await run(entry, [...args, '--is-bare-repository'], common, path.dirname(entry))
  const lines = result.toString('utf8').replace(/\r?\n$/, '').split(/\r?\n/)
  const [top, git, shared, bare] = lines
  if (lines.length !== 4 || !top || !git || !shared || bare !== 'false')
    throw new Refusal('GIT_REPOSITORY_REQUIRED', 'Select a local Git working directory.')
  if (![top, git, shared].every(path.isAbsolute))
    throw new Refusal('GIT_PATH_INVALID', 'Git returned a non-absolute directory.')
  const [actual, admin, backing] = await Promise.all([realpath(top), realpath(git), realpath(shared)])
  if (path.relative(entry, actual))
    throw new Refusal('GIT_ROOT_REQUIRED', 'Select the repository root as the working directory.')
  if (path.relative(layout.admin, admin) || path.relative(layout.common, backing)) throw changed()
  return Buffer.from([layout.root, admin, backing].join('\n') + '\n')
}

/** Only trusted Git directory operands can be shortened. Index records and user pathspec bytes pass through unchanged. */
export async function withWindowsGitPaths(
  cwd: string,
  args: string[],
  run: Run,
  knownCommon?: string,
  signal?: AbortSignal,
  privateIndex = false,
): Promise<Buffer> {
  if (process.platform !== 'win32') return run(cwd, args)
  const pinned = args[0]?.startsWith('--git-dir=') && args[1]?.startsWith('--work-tree=')
  const listing = args[0] === '--no-optional-locks' && args[1] === 'ls-files'
  const queryRoots =
    args.length === 5 &&
    args[0] === 'rev-parse' &&
    args[1] === '--show-toplevel' &&
    args[2] === '--absolute-git-dir' &&
    args[3] === '--path-format=absolute' &&
    args[4] === '--git-common-dir'
  const discovery = queryRoots || listing
  const dot = path.join(cwd, '.git')
  let gitDirPath = pinned
    ? args[0]!.slice('--git-dir='.length)
    : discovery
      ? await directoryPointer(dot, 'gitdir: ')
      : undefined
  if (discovery && tooLong(cwd) && !gitDirPath && (await metadata(dot))?.isDirectory()) gitDirPath = dot
  // Resolve relative commondir and gitdir records from the physical admin directory.
  // Otherwise `..` can walk up the gitfile's junction alias into a different checkout.
  const gitDir = discovery && gitDirPath ? await realpath(gitDirPath) : gitDirPath
  const backing = pinned
    ? knownCommon
    : gitDir
      ? await directoryPointer(path.join(gitDir, 'commondir'), '')
      : undefined
  const common = backing && backing !== gitDir ? backing : undefined
  const roots = [cwd, ...(gitDir ? [gitDir] : []), ...(common ? [common] : [])]
  if (!roots.some(tooLong) && !(gitDirPath && tooLong(gitDirPath))) return run(cwd, args)
  if (discovery) {
    if (!gitDir) throw new Refusal('GIT_REPOSITORY_REQUIRED', 'Select a local Git working directory.')
    if ((await lstat(dot)).isSymbolicLink()) throw changed()
    if (common) {
      const backlink = await directoryPointer(path.join(gitDir, 'gitdir'), '')
      if (!backlink || path.relative(await realpath(dot), await realpath(backlink))) throw changed()
    }
  }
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
  let entry: string | undefined
  const junction = async (value: string, link: string) => {
    const physical = await realpath(value)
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
      throw changed()
    return link
  }
  const short = async (value: string, leaf = '') => {
    if (!tooLong(path.join(value, leaf))) return value
    for (const mapped of links) {
      if (!within(mapped.physical, value)) continue
      const alias = path.join(mapped.link, path.relative(mapped.physical, value))
      if (!tooLong(path.join(alias, leaf))) return alias
    }
    return junction(value, path.join(dir, String(links.length)))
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
    if (discovery && gitDir) {
      if (!gitDirPath || path.relative(gitDir, await realpath(gitDirPath))) throw changed()
      const layout = {
        root: await realpath(cwd),
        dot: await realpath(dot),
        admin: gitDir,
        common: common ? await realpath(common) : gitDir,
      }
      const recheck = await verifyOwners(layout, short, signal)
      const launch = path.join(dir, 'files')
      await mkdir(launch)
      entry = launch
      const shared = common && relative(launch, await short(layout.common))
      await junction(layout.admin, path.join(launch, '.git'))
      const result = queryRoots
        ? await discover(run, launch, layout, args, shared)
        : await listingRoot(layout.root, launch, args, signal, () => run(launch, args, shared, dir))
      // Reject replacement at the same name between the owner check and Git's result.
      await recheck()
      return result
    }
    const checkout = await short(cwd)
    const admin = gitDir && (await short(gitDir))
    const shared = common && (await short(common))
    const command = pinned ? args.slice(2) : args
    // Even a relative --work-tree can force Git to canonicalize the junction.
    // Only commands on the pinned objects, refs or private index can omit it.
    const metadataOnly = pinned && tooLong(cwd) && metadataCommand(command, privateIndex)
    const launch = metadataOnly ? dir : checkout
    const argv = admin
      ? ['--git-dir=' + relative(launch, admin), ...(metadataOnly ? [] : ['--work-tree=.']), ...command]
      : args
    return await run(launch, argv, shared && relative(launch, shared), dir)
  } finally {
    // Remove only our junction entries, never recurse into a mapped working tree.
    for (const { link } of links.reverse()) {
      const info = await lstat(link)
      if (!info.isSymbolicLink())
        throw new Refusal('GIT_PATH_CLEANUP_FAILED', 'The temporary Git directory mapping changed.')
      await unlink(link)
    }
    if (entry) await rmdir(entry)
    await rmdir(dir)
  }
}
